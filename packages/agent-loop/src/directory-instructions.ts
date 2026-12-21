import { dirname, join, relative, resolve, sep } from 'node:path'

import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent } from '@harness/contracts/thread-event'
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, RcMap, Ref } from 'effect'

import { instructionPaths } from './instruction-paths.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { FileOperations, ToolWorkingDirectory } from './tool-registry.ts'

type FoundInstructions = Omit<InstructionFile, 'changed'>

type Lookup = {
  readonly workingDirectory: string
  readonly paths: ReadonlyArray<string>
}

const sharePending = (find: DirectoryInstructions['Service']['find']) =>
  Effect.gen(function* () {
    const pending: RcMap.RcMap<Lookup, ReadonlyArray<FoundInstructions>> = yield* RcMap.make({
      lookup: (key: Lookup) =>
        Effect.yieldNow.pipe(
          Effect.andThen(() => RcMap.invalidate(pending, key)),
          Effect.andThen(() => find(key.workingDirectory, key.paths)),
        ),
    })

    return DirectoryInstructions.of({
      find: (workingDirectory, paths) =>
        Effect.scoped(RcMap.get(pending, { workingDirectory, paths })),
    })
  })

const instructionFileName = 'AGENTS.md'

const instructionByteLimit = 32 * 1024

const eventTextLimit = 64 * 1024

const readConcurrency = 8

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
    Effect.flatMap(FileSystem.FileSystem, (fs) => {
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

      const active = Ref.makeUnsafe(0)

      const find = Effect.fnUntraced(function* (
        workingDirectory: string,
        paths: ReadonlyArray<string>,
      ) {
        const root = yield* fs
          .realPath(workingDirectory)
          .pipe(Effect.orElseSucceed(() => resolve(workingDirectory)))

        const running = yield* Ref.get(active)
        const concurrency = Math.max(1, Math.floor(readConcurrency / running))

        const chains = yield* Effect.forEach(paths, (path) => directoriesTo(root, path), {
          concurrency: paths.length < 2 ? 1 : concurrency,
        })

        const directories = [...new Set(chains.flat())]

        const files = yield* Effect.forEach(
          directories,
          (directory) => readInstructions(root, directory),
          {
            concurrency: directories.length < 2 ? 1 : concurrency,
          },
        )

        return Arr.getSomes(files)
      })

      return sharePending((workingDirectory, paths) =>
        Effect.acquireUseRelease(
          Ref.update(active, (count) => count + 1),
          () => find(workingDirectory, paths),
          () => Ref.update(active, (count) => count - 1),
        ),
      )
    }),
  )
}

const loadWith =
  (
    store: ThreadStore['Service'],
    directories: ToolWorkingDirectory['Service'],
    paths: ReturnType<typeof instructionPaths>,
    instructions: DirectoryInstructions['Service'],
  ) =>
  (threadId: ThreadId, runId: RunId, events: ReadonlyArray<ThreadEvent>) =>
    Effect.gen(function* () {
      const { touched, delivered } = paths(events)

      if (touched.length === 0) {
        return []
      }

      const workingDirectory = yield* Effect.option(directories.forThread(threadId))

      if (Option.isNone(workingDirectory)) {
        return []
      }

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
      onSome: (instructions) =>
        loadWith(store, directories, instructionPaths(fileOperations), instructions),
    }),
  )
