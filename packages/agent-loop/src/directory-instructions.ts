import { dirname, join, normalize, relative, resolve, sep } from 'node:path'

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

const ancestors = (root: string, file: string, directory: boolean) => {
  const found: Array<string> = []
  let current = directory ? file : dirname(file)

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

          return ancestors(
            root,
            real.value,
            Option.exists(info, ({ type }) => type === 'Directory'),
          )
        })

      const active = Ref.makeUnsafe(0)
      const budget = () => Math.max(1, Math.floor(readConcurrency / Ref.getUnsafe(active)))

      const locations = Effect.fnUntraced(function* (
        workingDirectory: string,
        paths: ReadonlyArray<string>,
      ) {
        const rootPath = fs
          .realPath(workingDirectory)
          .pipe(Effect.orElseSucceed(() => resolve(workingDirectory)))

        const [only] = paths

        if (paths.length === 1 && only && budget() >= 3 && normalize(only).split(sep)[0] !== '..') {
          const path = resolve(workingDirectory, only)

          const [root, file, info] = yield* Effect.all(
            [rootPath, Effect.option(fs.realPath(path)), Effect.option(fs.stat(path))],
            { concurrency: 3 },
          )

          if (Option.isSome(file) && Option.isSome(info)) {
            return {
              root,
              directories: ancestors(root, file.value, info.value.type === 'Directory'),
            }
          }

          const missing = Option.isNone(file) && path === resolve(root, only)

          return { root, directories: yield* directoriesTo(root, missing ? dirname(path) : only) }
        }

        const root = yield* rootPath

        const chains = yield* Effect.forEach(paths, (path) => directoriesTo(root, path), {
          concurrency: paths.length < 2 ? 1 : budget(),
        })

        return { root, directories: [...new Set(chains.flat())] }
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

      const find = Effect.fnUntraced(function* (
        workingDirectory: string,
        paths: ReadonlyArray<string>,
      ) {
        const { root, directories } = yield* locations(workingDirectory, paths)

        const files = yield* Effect.forEach(
          directories,
          (directory) => readInstructions(root, directory),
          {
            concurrency: directories.length < 2 ? 1 : budget(),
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

const findInstructions = (
  directories: ToolWorkingDirectory['Service'],
  instructions: DirectoryInstructions['Service'],
  threadId: ThreadId,
  { touched, delivered }: ReturnType<ReturnType<typeof instructionPaths>>,
) =>
  Effect.gen(function* () {
    const workingDirectory = yield* Effect.option(directories.forThread(threadId))

    if (Option.isNone(workingDirectory)) {
      return []
    }

    const found = yield* instructions.find(workingDirectory.value, touched)

    return withinEventLimit(
      found
        .filter(({ path, text }) => delivered.get(path) !== text)
        .map((file): InstructionFile => ({ ...file, changed: delivered.has(file.path) })),
    )
  })

export const instructionLoader = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  directories: ToolWorkingDirectory['Service'],
  fileOperations: FileOperations,
) {
  const instructions = Option.getOrUndefined(yield* Effect.serviceOption(DirectoryInstructions))
  const paths = instructionPaths(fileOperations)

  const lookup = (threadId: ThreadId, events: ReadonlyArray<ThreadEvent>) => {
    if (!instructions) {
      return
    }

    const window = paths(events)

    return window.touched.length
      ? findInstructions(directories, instructions, threadId, window)
      : undefined
  }

  const load = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    events: ReadonlyArray<ThreadEvent>,
    staged = false,
    prepared?: ReadonlyArray<InstructionFile>,
  ): Effect.fn.Return<ReadonlyArray<ThreadEvent>, ThreadStoreError> {
    const files = prepared ?? (yield* lookup(threadId, events) ?? Effect.succeed([]))

    if (!Arr.isReadonlyArrayNonEmpty(files)) {
      return []
    }

    const event = { _tag: 'InstructionsLoaded', runId, files } as const

    return staged ? yield* store.stage(threadId, [event]) : [yield* store.append(threadId, event)]
  })

  return Object.assign(load, { lookup })
})

export type InstructionLoader = Effect.Success<ReturnType<typeof instructionLoader>>
