import { dirname, join, relative, resolve, sep } from 'node:path'

import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent } from '@harness/contracts/thread-event'
import { Array as Arr, Context, Effect, FileSystem, Layer, Option } from 'effect'

import { callKey } from './cell-collection.ts'
import { responseEntries } from './history-summary.ts'
import type { FileOperations } from './history-summary.ts'
import { latestCompaction } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { ToolWorkingDirectory } from './tool-registry.ts'

type FoundInstructions = Omit<InstructionFile, 'changed'>

const instructionFileName = 'AGENTS.md'

const instructionByteLimit = 32 * 1024

const eventTextLimit = 64 * 1024

const withinEventLimit = (files: ReadonlyArray<InstructionFile>) => {
  const kept: Array<InstructionFile> = []
  let size = 0

  for (const file of files) {
    size += file.text.length

    if (size > eventTextLimit) {
      break
    }

    kept.push(file)
  }

  return kept
}

const boundedText = (bytes: Uint8Array, path: string) => {
  const text = new TextDecoder().decode(bytes.subarray(0, instructionByteLimit))

  return bytes.length > instructionByteLimit
    ? `${text.replace(/\uFFFD$/u, '')}\n\n[Truncated at 32 KiB. Read ${path} for the rest.]`
    : text
}

const inside = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`)

export class DirectoryInstructions extends Context.Service<
  DirectoryInstructions,
  {
    readonly find: (
      workingDirectory: string,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<FoundInstructions>>
  }
>()('@harness/agent-loop/DirectoryInstructions') {
  static readonly layer = Layer.effect(
    DirectoryInstructions,
    Effect.map(FileSystem.FileSystem, (fs) => {
      const nearestReal = (path: string): Effect.Effect<Option.Option<string>> =>
        fs.realPath(path).pipe(
          Effect.map(Option.some),
          Effect.catch(() =>
            dirname(path) === path ? Effect.succeedNone : nearestReal(dirname(path)),
          ),
        )

      const directoriesTo = (root: string, touched: string) =>
        Effect.gen(function* () {
          const real = yield* nearestReal(resolve(root, touched))

          if (Option.isNone(real)) {
            return []
          }

          const info = yield* Effect.option(fs.stat(real.value))
          const found: Array<string> = []

          let current = Option.exists(info, ({ type }) => type === 'Directory')
            ? real.value
            : dirname(real.value)

          while (current !== root && inside(root, current)) {
            found.unshift(current)

            current = dirname(current)
          }

          return found
        })

      const readInstructions = (root: string, directory: string) => {
        const file = join(directory, instructionFileName)

        const path = relative(root, file).split(sep).join('/')

        return fs.realPath(file).pipe(
          Effect.flatMap((real) =>
            inside(root, real)
              ? Effect.scoped(
                  Effect.flatMap(fs.open(real), (handle) =>
                    handle.readAlloc(instructionByteLimit + 1),
                  ),
                ).pipe(
                  Effect.map((bytes) =>
                    Option.some({
                      path,
                      text: boundedText(
                        Option.getOrElse(bytes, () => new Uint8Array()),
                        path,
                      ),
                    }),
                  ),
                )
              : Effect.succeedNone,
          ),
          Effect.orElseSucceed(() => Option.none<FoundInstructions>()),
        )
      }

      return DirectoryInstructions.of({
        find: (workingDirectory, paths) =>
          Effect.gen(function* () {
            const root = yield* fs
              .realPath(workingDirectory)
              .pipe(Effect.orElseSucceed(() => resolve(workingDirectory)))

            const chains = yield* Effect.forEach(paths, (path) => directoriesTo(root, path))

            const files = yield* Effect.forEach([...new Set(chains.flat())], (directory) =>
              readInstructions(root, directory),
            )

            return Arr.getSomes(files)
          }),
      })
    }),
  )
}

const contextStart = (events: ReadonlyArray<ThreadEvent>) =>
  Option.match(latestCompaction(events), {
    onNone: () => 0,
    onSome: ({ firstKept }) => firstKept,
  })

const touchedPaths = (
  events: ReadonlyArray<ThreadEvent>,
  from: number,
  fileOperations: FileOperations,
) => {
  const { calls } = responseEntries(events)

  const paths = events.flatMap((event) => {
    if (
      event._tag !== 'ToolCallFinished' ||
      event.sequence < from ||
      event.outcome._tag !== 'Completed'
    ) {
      return []
    }

    const call = calls.get(callKey(event.runId, event.toolCallId, event.nested?.cellId))

    return call ? fileOperations(call).map(({ path }) => path) : []
  })

  return [...new Set(paths)]
}

const deliveredInstructions = (events: ReadonlyArray<ThreadEvent>, from: number) => {
  const delivered = new Map<string, string>()

  for (const event of events) {
    if (event._tag === 'InstructionsLoaded' && event.sequence >= from) {
      for (const { path, text } of event.files) {
        delivered.set(path, text)
      }
    }
  }

  return delivered
}

const loadWith =
  (
    store: ThreadStore['Service'],
    directories: ToolWorkingDirectory['Service'],
    fileOperations: FileOperations,
    instructions: DirectoryInstructions['Service'],
  ) =>
  (threadId: ThreadId, runId: RunId, events: ReadonlyArray<ThreadEvent>) =>
    Effect.gen(function* () {
      const from = contextStart(events)
      const touched = touchedPaths(events, from, fileOperations)

      if (touched.length === 0) {
        return []
      }

      const workingDirectory = yield* Effect.option(directories.forThread(threadId))

      if (Option.isNone(workingDirectory)) {
        return []
      }

      const delivered = deliveredInstructions(events, from)
      const found = yield* instructions.find(workingDirectory.value, touched)

      const files = withinEventLimit(
        found
          .filter(({ path, text }) => delivered.get(path) !== text)
          .map((file): InstructionFile => ({ ...file, changed: delivered.has(file.path) })),
      )

      return Arr.isArrayNonEmpty(files)
        ? [yield* store.append(threadId, { _tag: 'InstructionsLoaded', runId, files })]
        : []
    })

export type InstructionLoader = (
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>

export const instructionLoader = (
  store: ThreadStore['Service'],
  directories: ToolWorkingDirectory['Service'],
  fileOperations: FileOperations,
) =>
  Effect.map(
    Effect.serviceOption(DirectoryInstructions),
    Option.match({
      onNone: () => () => Effect.succeed<ReadonlyArray<ThreadEvent>>([]),
      onSome: (instructions) => loadWith(store, directories, fileOperations, instructions),
    }),
  )
