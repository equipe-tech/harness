import { join } from 'node:path'

import type { ProviderName } from '@harness/contracts/provider-account'
import { Effect, FileSystem, Option } from 'effect'

import { sessionFile } from './agent-session-reader.ts'
import type { SessionFile } from './agent-session-reader.ts'
import type { ProviderHomes } from './usage-transcript-files.ts'

const transcriptLimit = 5000
const operationLimit = transcriptLimit * 4

type Operations = { remaining: number; truncated: boolean }

const takeOperation = (operations: Operations) => {
  if (operations.remaining <= 0) {
    operations.truncated = true

    return false
  }

  operations.remaining -= 1

  return true
}

const entriesOf = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(directory)).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

const listEntries = (directory: string, operations: Operations) =>
  takeOperation(operations) ? entriesOf(directory) : Effect.succeed([])

const readFiles = Effect.fnUntraced(function* (
  paths: ReadonlyArray<string>,
  operations: Operations,
) {
  const allowed = paths.filter(() => takeOperation(operations))
  const files = yield* Effect.forEach(allowed, sessionFile, { concurrency: 16 })

  return files.flatMap(Option.toArray)
})

const folderTime = (path: string) =>
  Effect.tryPromise(() => Bun.file(path).stat()).pipe(
    Effect.map((info) => (info.isDirectory() ? info.mtimeMs : undefined)),
    Effect.orElseSucceed(() => undefined),
  )

const claudeFiles = Effect.fnUntraced(function* (home: string, operations: Operations) {
  const root = join(home, 'projects')
  const names = yield* listEntries(root, operations)

  const dated = yield* Effect.forEach(
    names,
    (name) => Effect.map(folderTime(join(root, name)), (at) => ({ name, at })),
    { concurrency: 16 },
  )

  const folders = dated
    .flatMap(({ name, at }) => (at === undefined ? [] : [{ name, at }]))
    .sort((left, right) => right.at - left.at || left.name.localeCompare(right.name))

  const files: Array<SessionFile> = []

  for (const { name } of folders) {
    const entries = yield* listEntries(join(root, name), operations)
    const transcripts = entries.filter((entry) => entry.endsWith('.jsonl'))

    files.push(
      ...(yield* readFiles(
        transcripts.map((entry) => join(root, name, entry)),
        operations,
      )),
    )
  }

  return files
})

const isRollout = (name: string) => /^rollout-.*\.jsonl(?:\.zst)?$/u.test(name)

const newestNames = (names: ReadonlyArray<string>) => names.toSorted().toReversed()

const codexFiles = Effect.fnUntraced(function* (home: string, operations: Operations) {
  let folders = [join(home, 'sessions')]

  for (const _level of ['year', 'month', 'day']) {
    const nested = yield* Effect.forEach(folders, (folder) =>
      Effect.map(listEntries(folder, operations), (names) =>
        newestNames(names).map((name) => join(folder, name)),
      ),
    )

    folders = nested.flat()
  }

  const files: Array<SessionFile> = []

  for (const folder of folders) {
    const names = yield* listEntries(folder, operations)

    files.push(
      ...(yield* readFiles(
        newestNames(names.filter(isRollout)).map((name) => join(folder, name)),
        operations,
      )),
    )
  }

  return files
})

export const newestFirst = (left: SessionFile, right: SessionFile) =>
  right.modifiedAt - left.modifiedAt || (left.path < right.path ? 1 : -1)

export const sessionFiles = Effect.fnUntraced(function* (
  homes: ProviderHomes,
  provider: ProviderName,
) {
  const operations: Operations = { remaining: operationLimit, truncated: false }

  const files =
    provider === 'Claude'
      ? yield* claudeFiles(homes.claude, operations)
      : yield* codexFiles(homes.codex, operations)

  return {
    files: files.sort(newestFirst).slice(0, transcriptLimit),
    truncated: operations.truncated || files.length > transcriptLimit,
  }
})

const rolloutId =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl(?:\.zst)?$/iu

export const codexThreadOf = (path: string) => rolloutId.exec(path)?.[1]

const rolloutOf = (path: string) => {
  const match = rolloutId.exec(path)

  return match?.[2] ?? match?.[1]
}

export const codexBaseFile = Effect.fnUntraced(function* (
  home: string,
  known: ReadonlyArray<SessionFile>,
  id: string,
) {
  const found = known.find(({ path }) => rolloutOf(path) === id)

  if (found !== undefined) {
    return yield* sessionFile(found.path)
  }

  const archive = join(home, 'archived_sessions')
  const names = yield* entriesOf(archive)
  const archived = names.find((name) => isRollout(name) && rolloutOf(name) === id)

  return archived === undefined ? Option.none() : yield* sessionFile(join(archive, archived))
})
