import { join } from 'node:path'

import { Config, Effect, FileSystem, Option, Schema } from 'effect'

import { unreadFile } from './usage-index.ts'
import type { FileProgress, OriginalRecord, UsageIndex } from './usage-index.ts'
import { claudeTranscript, codexTranscript } from './usage-transcripts.ts'
import type { TranscriptFormat } from './usage-transcripts.ts'

export type TranscriptFolder = {
  readonly folder: string
  readonly provider: OriginalRecord['provider']
  readonly format: TranscriptFormat
}

const homeFolder = (name: string, fallback: string) =>
  Config.schema(Schema.NonEmptyString, name).pipe(Effect.orElseSucceed(() => fallback))

export const providerHomes = (home: string) =>
  Effect.all({
    claude: homeFolder('CLAUDE_CONFIG_DIR', join(home, '.claude')),
    codex: homeFolder('CODEX_HOME', join(home, '.codex')),
  })

export type ProviderHomes = Effect.Success<ReturnType<typeof providerHomes>>

export const transcriptFolders = Effect.fnUntraced(function* (home: string) {
  const { claude, codex } = yield* providerHomes(home)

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
const newline = 10

const hashPrefix = Effect.fnUntraced(function* (
  file: FileSystem.File,
  offset: number,
  buffer: Buffer,
) {
  const hasher = new Bun.CryptoHasher('sha256')
  let position = 0

  while (position < offset) {
    const part = buffer.subarray(0, Math.min(buffer.length, offset - position))
    const bytesRead = yield* file.read(part, { position: BigInt(position) })

    if (bytesRead === 0) {
      return hasher
    }

    hasher.update(part.subarray(0, bytesRead))

    position += bytesRead

    yield* Effect.yieldNow
  }

  return hasher
})

const digest = (hasher: Bun.CryptoHasher) => hasher.copy().digest('hex')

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
    Effect.map(({ size, ctimeMs }) => ({ size, changed: String(ctimeMs) })),
    Effect.option,
  )

const readTranscript = Effect.fnUntraced(function* (
  path: string,
  folder: TranscriptFolder,
  saved: FileProgress,
  changed: string,
  save: UsageIndex['saveFile'],
) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.open(path)
  const buffer = Buffer.alloc(chunkSize)
  const known = yield* hashPrefix(file, saved.offset, buffer)
  const continues = digest(known) === saved.prefix
  const hasher = continues ? known : new Bun.CryptoHasher('sha256')
  let { offset, state } = continues ? saved : unreadFile
  let position = offset
  let rest: Buffer = Buffer.alloc(0)

  while (true) {
    const bytesRead = yield* file.read(buffer, { position: BigInt(position) })

    if (bytesRead === 0) {
      yield* save(path, { offset, state, changed, prefix: digest(hasher) }, [])

      return
    }

    position += bytesRead

    const chunk = Buffer.concat([rest, buffer.subarray(0, bytesRead)])
    const lines = readLines(chunk, folder, state)

    state = lines.state

    rest = lines.rest

    offset = position - rest.length

    hasher.update(chunk.subarray(0, chunk.length - rest.length))

    yield* save(path, { offset, state, changed, prefix: digest(hasher) }, lines.records)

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
          (current.size === saved.offset && current.changed === saved.changed)

        return unchanged
          ? []
          : [readTranscript(path, folder, saved, current.changed, index.saveFile)]
      })
    }),
  )

  return pending.flat()
})
