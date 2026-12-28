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

const directoryChain = (root: string, directory: string) => {
  const found: Array<string> = []
  let current = directory

  while (current !== root && inside(root, current)) {
    found.unshift(current)

    current = dirname(current)
  }

  return found
}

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
      const directoriesAt = (root: string, real: string) =>
        Effect.match(fs.stat(real), {
          onFailure: () => directoryChain(root, dirname(real)),
          onSuccess: ({ type }) =>
            directoryChain(root, type === 'Directory' ? real : dirname(real)),
        })

      const ancestorDirectories = (root: string, path: string) => {
        const parent = dirname(path)

        return parent === path ? Effect.succeed([]) : directoriesTo(root, parent)
      }

      const directoriesTo = (
        root: string,
        path: string,
        fallback?: Effect.Effect<Array<string>>,
        directory = false,
      ): Effect.Effect<Array<string>> =>
        Effect.gen(function* () {
          const real = yield* Effect.option(fs.realPath(path))

          if (Option.isNone(real)) {
            return yield* fallback ?? ancestorDirectories(root, path)
          }

          return directory
            ? directoryChain(root, real.value)
            : yield* directoriesAt(root, real.value)
        })

      const siblingLookup = Effect.fnUntraced(function* (root: string, parent: string) {
        const pending = yield* Effect.cachedWithTTL(
          Effect.gen(function* () {
            const real = yield* Effect.option(fs.realPath(parent))

            const fallback = yield* Effect.cached(
              Option.isSome(real)
                ? directoriesAt(root, real.value)
                : ancestorDirectories(root, parent),
            )

            return { real, fallback }
          }),
          0,
        )

        const fallback = Effect.flatMap(pending, (lookup) => lookup.fallback)

        return Effect.fnUntraced(function* (path: string) {
          const info = yield* Effect.option(fs.lstat(path))
          const type = Option.getOrUndefined(info)?.type

          if (type === 'File') {
            const { real } = yield* pending

            if (Option.isSome(real)) {
              return directoryChain(root, real.value)
            }
          }

          return yield* directoriesTo(root, path, fallback, type === 'Directory')
        })
      })

      const directoryLookups = Effect.fnUntraced(function* (
        root: string,
        paths: ReadonlyArray<string>,
        concurrency: number,
      ) {
        if (concurrency === 1) {
          return yield* Effect.forEach(paths, (path) => directoriesTo(root, resolve(root, path)))
        }

        const touched = paths.map((path, index) => ({ path: resolve(root, path), index }))
        const groups = Map.groupBy(touched, ({ path }) => dirname(path))

        if (groups.size === touched.length) {
          return yield* Effect.forEach(touched, ({ path }) => directoriesTo(root, path), {
            concurrency,
          })
        }

        const work: Array<Effect.Effect<void>> = []
        const chains: Array<Array<string>> = []

        for (const [parent, children] of groups) {
          const lookup =
            children.length > 1
              ? yield* siblingLookup(root, parent)
              : (path: string) => directoriesTo(root, path)

          for (const { path, index } of children) {
            work.push(
              Effect.map(lookup(path), (chain) => {
                chains[index] = chain
              }),
            )
          }
        }

        yield* Effect.all(work, { concurrency, discard: true })

        return chains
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

        const chains = yield* directoryLookups(root, paths, paths.length < 2 ? 1 : concurrency)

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
