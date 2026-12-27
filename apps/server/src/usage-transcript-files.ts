import { join } from 'node:path'

import { Config, Effect, FileSystem, Option, Schema } from 'effect'

import { unreadFile } from './usage-index.ts'
import type { FileProgress, FileVersion, OriginalRecord, UsageIndex } from './usage-index.ts'
import { claudeTranscript, codexTranscript } from './usage-transcripts.ts'
import type { TranscriptFormat } from './usage-transcripts.ts'

export type TranscriptFolder = {
  readonly folder: string
  readonly provider: OriginalRecord['provider']
  readonly format: TranscriptFormat
}

const homeFolder = (name: string, fallback: string) =>
  Config.schema(Schema.NonEmptyString, name).pipe(
    Config.option,
    Effect.map(Option.getOrElse(() => fallback)),
    Effect.orElseSucceed(() => fallback),
  )

export const transcriptFolders = Effect.fnUntraced(function* (home: string) {
  const claude = yield* homeFolder('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  const codex = yield* homeFolder('CODEX_HOME', join(home, '.codex'))

  return [
    {
      folder: join(claude, 'projects'),
      provider: 'Claude',
      format: claudeTranscript,
    },
    { folder: join(codex, 'sessions'), provider: 'Codex', format: codexTranscript },
    { folder: join(codex, 'archived_sessions'), provider: 'Codex', format: codexTranscript },
  ] satisfies ReadonlyArray<TranscriptFolder>
})

const listTranscripts = ({ folder }: TranscriptFolder) =>
  Effect.tryPromise(() =>
    Array.fromAsync(new Bun.Glob('**/*.jsonl').scan({ cwd: folder, absolute: true })),
  ).pipe(Effect.orElseSucceed(() => []))

const chunkSize = 4 * 1024 * 1024
const longestLine = 16 * 1024 * 1024
const tailSize = 1024
const newline = 10

const tailBefore = Effect.fnUntraced(function* (file: FileSystem.File, offset: number) {
  if (offset === 0) {
    return ''
  }

  const bytes = Buffer.alloc(Math.min(offset, tailSize))
  const read = yield* file.read(bytes, { position: BigInt(offset - bytes.length) })

  return String(Bun.hash(bytes.subarray(0, read)))
})

const readLines = (
  chunk: Buffer,
  { provider, format }: TranscriptFolder,
  initial: FileProgress['state'],
) => {
  const records: Array<OriginalRecord> = []
  let state = initial
  let start = 0

  for (let end = chunk.indexOf(newline); end !== -1; end = chunk.indexOf(newline, start)) {
    const line = chunk.subarray(start, end)

    if (format.markers.some((marker) => line.includes(marker))) {
      const reading = format.read(line.toString(), state)

      state = reading.state

      records.push(
        ...reading.records.map((record) => ({ ...record, provider, source: 'Outside' as const })),
      )
    }

    start = end + 1
  }

  const rest = chunk.subarray(start)

  return { records, state, rest: rest.length > longestLine ? Buffer.alloc(0) : rest }
}

const readVersion = (path: string) =>
  Effect.tryPromise(() => Bun.file(path).stat()).pipe(
    Effect.map(({ size, dev, ino, ctimeMs }) => ({
      size,
      version: { identity: `${dev}:${ino}`, changed: String(ctimeMs) },
    })),
    Effect.option,
  )

const readTranscript = Effect.fnUntraced(function* (
  path: string,
  folder: TranscriptFolder,
  saved: FileProgress,
  version: FileVersion,
  save: UsageIndex['saveFile'],
) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.open(path)

  const continues =
    version.identity === saved.identity && (yield* tailBefore(file, saved.offset)) === saved.tail

  const buffer = Buffer.alloc(chunkSize)
  let { offset, state } = continues ? saved : unreadFile
  let position = offset
  let rest: Buffer = Buffer.alloc(0)

  while (true) {
    const bytesRead = yield* file.read(buffer, { position: BigInt(position) })

    if (bytesRead === 0) {
      yield* save(path, { offset, state, ...version, tail: yield* tailBefore(file, offset) }, [])

      return
    }

    position += bytesRead

    const lines = readLines(Buffer.concat([rest, buffer.subarray(0, bytesRead)]), folder, state)

    state = lines.state

    rest = lines.rest

    offset = position - rest.length

    yield* save(
      path,
      { offset, state, ...version, tail: yield* tailBefore(file, offset) },
      lines.records,
    )

    yield* Effect.yieldNow
  }
}, Effect.scoped)

export const pendingTranscripts = Effect.fnUntraced(function* (
  index: UsageIndex,
  folders: ReadonlyArray<TranscriptFolder>,
) {
  const read = yield* index.files

  const pending = yield* Effect.forEach(folders, (folder) =>
    Effect.gen(function* () {
      const paths = yield* listTranscripts(folder)
      const found = yield* Effect.forEach(paths, readVersion, { concurrency: 16 })

      return paths.flatMap((path, position) => {
        const current = Option.getOrUndefined(found[position] ?? Option.none())
        const saved = read.get(path) ?? unreadFile

        const unchanged =
          current === undefined ||
          (current.size === saved.offset &&
            current.version.identity === saved.identity &&
            current.version.changed === saved.changed)

        return unchanged
          ? []
          : [readTranscript(path, folder, saved, current.version, index.saveFile)]
      })
    }),
  )

  return pending.flat()
})
